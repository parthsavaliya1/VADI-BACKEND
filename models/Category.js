const mongoose = require("mongoose");

const CategorySchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      unique: true,
    },

    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
    },

    image: {
      type: String, // category icon/banner
    },

    sortOrder: {
      type: Number,
      default: 0, // controls display order
    },

    showOnHome: {
      type: Boolean,
      default: true,
    },

    comingSoon: {
      type: Boolean,
      default: false,
    },

    isActive: {
      type: Boolean,
      default: true,
    },

    approvalStatus: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "approved",
      index: true,
    },

    createdBySeller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Seller",
      index: true,
    },
  },
  { timestamps: true },
);

// Indexes
CategorySchema.index({ isActive: 1, sortOrder: 1 });

module.exports = mongoose.model("Category", CategorySchema);
